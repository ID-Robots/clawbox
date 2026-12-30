/**
 * ONE `models.list` answer from the pinned gateway, and what the pinned CLI prints for it.
 *
 * OpenClaw 2026.12.22. RE-CHECKED against the published package by evaluating its own row
 * mapping, `--json` printer and stderr loop over `GATEWAY_ANSWER` (both orders of the
 * outcomes): the stdout is the 2026.12.6 one, and of the stderr only the sentence for an
 * unavailable provider changed. Three things are new outside this answer: the key is
 * `buildModelCatalogRef` (always the provider in front of the id), `--refresh` connects with
 * `model-catalog-refresh-wait`, and a refresh that did not finish says so
 * (src/lib/openclaw-models-list.ts carries all three).
 *
 * OpenClaw 2026.12.6, unchanged from the 2026.12.2 one. RE-CHECKED for 2026.12.6 against the
 * published package: `list.list-command` and `catalog-warnings` differ from 2026.12.2's only in
 * the names of the chunks they import, the `modelKey` and `sanitizeTerminalText` modules are
 * byte-identical, the model protocol schemas read the same, and `GATEWAY_ANSWER` passes
 * 2026.12.6's own `ModelsListResultSchema` (typebox `Value.Check`).
 *
 * OpenClaw 2026.12.2, unchanged from the 2026.11.12 one. RE-CHECKED for 2026.12.2 against
 * the published package: `list.list-command` and `catalog-warnings` differ from 2026.11.12's
 * only in import order (the request, `toCliModelRow`, the `--json` printer and every stderr
 * sentence are byte-identical), `GATEWAY_ANSWER` passes 2026.12.2's own
 * `ModelsListResultSchema` (typebox `Value.Check`, as it passes 2026.11.12's), and the one
 * behavioural change in reach, `modelKey` no longer keeping an `ollama/` id unprefixed,
 * touches no anthropic row here (src/lib/openclaw-models-list.ts carries it).
 *
 * As checked for 2026.11.12: `GATEWAY_ANSWER` is shaped by that version's own protocol
 * schema (`packages/gateway-protocol`: `ModelsListResultSchema` and
 * `ModelChoiceSchema`, both closed objects; 2026.11.12 adds only optional
 * fields, which this answer leaves out, among them a row's `providerName` and
 * `providerIcon` and the result's `providerPresentations`, `utilityModel` and
 * `refreshFailures`;
 * 2026.11.5 had added the optional `family` on a model row, the developer lineage the catalogue
 * declares, which the CLI drops and which this answer carries on its anthropic
 * rows; 2026.11.3 had added the ready outcome's optional
 * `unlistedConfiguredModelIds`, which this answer still carries). Its rows are
 * based on the anthropic rows of the plugin manifest the package bundles (one
 * without `input`, one without context windows), with fields the CLI drops left
 * in (reasoning, context windows, fast mode, recommended, unavailableReason).
 *
 * The CLI side is NOT derived from ClawBox's projection. `CLI_STDOUT` and
 * `CLI_STDERR` are what that version's own `toCliModelRow`, the `--json` printer
 * and the stderr loop (`src/commands/models/list.list-command.ts`, with the
 * catalog warnings of `src/commands/models/catalog-warnings.ts` it prints
 * first) wrote for this answer. Between 2026.11.3 and 2026.11.5 the command was
 * only restructured (the table printer moved into it, `modelKey` into another
 * bundle file): the request, the row mapping, `modelKey`, the warning sentences
 * and the JSON shape read the same in both packages, so the sides below are the
 * 2026.11.3 ones, kept. 2026.11.12 changed only the stderr: the not-ready
 * sentences joined the catalog warnings, so every line comes in the order of
 * `providerOutcomes` with the refresh warning last, and both now point at
 * `openclaw models list --refresh`. CHECKED against the published 2026.11.12
 * package by evaluating its own stderr loop and `--json` printer over
 * `GATEWAY_ANSWER` (both orders of the outcomes): the stdout is `CLI_STDOUT`
 * unchanged and the stderr is the two lists below. CHECKED LIVE against 2026.11.5 on a lab board: for the
 * anthropic, openai and deepseek providers, `openclaw models list --provider
 * <p> --all --json` printed exactly what `cliJsonFromModelsList` makes of the
 * running gateway's own `models.list` answer (10, 16 and 4 rows, the provider
 * outcomes included). `CLI_STDERR_OUTCOMES_REVERSED` is the same answer with
 * `providerOutcomes` in the opposite order. The gateway's order is not fixed (it
 * follows the catalogue's discovery and account-selection history), and the CLI
 * prints the outcomes as sent.
 *
 * A pin bump re-checks the CLI side (src/tests/unit/harness-pins.test.ts says when):
 * in a throwaway HOME, OPENCLAW_HOME and OPENCLAW_STATE_DIR, evaluate that
 * version's `toCliModelRow`, the `--json` printer and the stderr loop of
 * `modelsListCommand`, taken from the package's `dist/list.list-command-*.mjs`,
 * over `GATEWAY_ANSWER`, with `modelKey` and `sanitizeTerminalText` imported as
 * that file imports them, or compare a live gateway's answer with the CLI's
 * own output as above.
 */

export const GATEWAY_ANSWER = {
  models: [
    {
      id: "claude-opus-5-5",
      name: "Claude Opus 5.5",
      provider: "anthropic",
      family: "anthropic",
      alias: "opus",
      tags: [
        "default"
      ],
      available: true,
      contextWindow: 1000000,
      contextTokens: 200000,
      local: false,
      contextWindows: [
        {
          id: "200k",
          label: "200K",
          contextWindow: 200000
        },
        {
          id: "1m",
          label: "1M",
          contextWindow: 1000000
        }
      ],
      contextWindowDefault: "1m",
      reasoning: true,
      effectiveFastMode: false,
      supportsTools: true,
      input: [
        "text",
        "image"
      ],
      recommended: true
    },
    {
      id: "claude-sonnet-5-5",
      name: "Claude Sonnet 5.5",
      provider: "anthropic",
      family: "anthropic",
      alias: "sonnet",
      tags: [
        "alias:sonnet"
      ],
      available: true,
      contextWindow: 1000000,
      local: false,
      reasoning: true,
      supportsTools: true,
      input: [
        "text",
        "image"
      ],
      recommended: true
    },
    {
      id: "claude-haiku-5-5",
      name: "Claude Haiku 5.5",
      provider: "anthropic",
      family: "anthropic",
      available: false,
      unavailableReason: "missing-auth",
      contextWindow: 1000000,
      local: false,
      reasoning: true
    }
  ],
  refreshFailed: true,
  providerOutcomes: [
    {
      provider: "litellm",
      status: "unavailable"
    },
    {
      provider: "openai",
      profileId: "openai:default",
      status: "auth-rejected"
    },
    {
      provider: "anthropic",
      profileId: "anthropic:default",
      status: "ready",
      unlistedConfiguredModelIds: [
        "claude-opus-4-7"
      ]
    }
  ]
};

export const CLI_STDOUT = {
  count: 3,
  models: [
    {
      key: "anthropic/claude-opus-5-5",
      name: "Claude Opus 5.5",
      input: "text+image",
      contextWindow: 1000000,
      contextTokens: 200000,
      local: false,
      available: true,
      tags: [
        "default",
        "alias:opus"
      ]
    },
    {
      key: "anthropic/claude-sonnet-5-5",
      name: "Claude Sonnet 5.5",
      input: "text+image",
      contextWindow: 1000000,
      local: false,
      available: true,
      tags: [
        "alias:sonnet"
      ]
    },
    {
      key: "anthropic/claude-haiku-5-5",
      name: "Claude Haiku 5.5",
      input: "-",
      contextWindow: 1000000,
      local: false,
      available: false,
      tags: []
    }
  ],
  providerOutcomes: [
    {
      provider: "litellm",
      status: "unavailable"
    },
    {
      provider: "openai",
      profileId: "openai:default",
      status: "auth-rejected"
    },
    {
      provider: "anthropic",
      profileId: "anthropic:default",
      status: "ready",
      unlistedConfiguredModelIds: [
        "claude-opus-4-7"
      ]
    }
  ]
};

export const CLI_STDERR = [
  "Model discovery is unavailable for litellm. Check provider credentials and models.providers.litellm.baseUrl on the selected Gateway, then run openclaw models list --refresh.",
  "Model discovery authentication was rejected for openai (profile openai:default). Open Models in the Control UI to check sign-in and catalog access, then run openclaw models list --refresh.",
  "Configured model \"anthropic/claude-opus-4-7\" is not present in the provider's last successful server catalog (profile anthropic:default). Pull or download it on that server, or fix the configured model name; then run openclaw models list --refresh. The model remains selectable.",
  "Model discovery could not refresh all providers. Showing the available published model list."
];

export const CLI_STDERR_OUTCOMES_REVERSED = [
  "Configured model \"anthropic/claude-opus-4-7\" is not present in the provider's last successful server catalog (profile anthropic:default). Pull or download it on that server, or fix the configured model name; then run openclaw models list --refresh. The model remains selectable.",
  "Model discovery authentication was rejected for openai (profile openai:default). Open Models in the Control UI to check sign-in and catalog access, then run openclaw models list --refresh.",
  "Model discovery is unavailable for litellm. Check provider credentials and models.providers.litellm.baseUrl on the selected Gateway, then run openclaw models list --refresh.",
  "Model discovery could not refresh all providers. Showing the available published model list."
];
